#!/usr/bin/env bash
# Builds SR&C's AWS environment (IS 404). Run it in AWS CloudShell (us-east-1):
#   git clone https://github.com/Aaronpace7913/srca && cd srca && bash infra/aws-setup.sh
# Safe to re-run: every step checks whether its resource already exists.
# It pauses once to ask YOU to type the first admin's email and password (never stored in the repo).
set -euo pipefail
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1
APP=srca; ENV=srca-prod; DOMAIN=srcasolomon.org; DB=srca-db; STACK=srca-vpc
say(){ printf '\n\033[1;36m== %s\033[0m\n' "$*"; }
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
say "Account $ACCOUNT, region $AWS_REGION"

# ---------- 0. Questions up front, so you can walk away while it builds ----------
NEED_ENV=1; aws elasticbeanstalk describe-environments --environment-names $ENV --query "Environments[?Status!='Terminated'] | [0].EnvironmentName" --output text 2>/dev/null | grep -q $ENV && NEED_ENV=0
read -rp "Email for the \$1 real-charge budget alert: " BUDGET_EMAIL
if [ $NEED_ENV = 1 ]; then
  echo "First admin account for the website (you'll set up the authenticator app at first sign-in):"
  read -rp "  Admin email: " ADMIN_EMAIL
  read -rsp "  Admin password (12+ characters, not shown): " ADMIN_PW; echo
  [ ${#ADMIN_PW} -ge 12 ] || { echo "Password must be at least 12 characters."; exit 1; }
fi

# ---------- Budget alert: email if real charges (after credits) pass $1 in a month ----------
say "Budget alert (\$1/month, after credits) to $BUDGET_EMAIL"
aws budgets describe-budget --account-id $ACCOUNT --budget-name srca-real-charges >/dev/null 2>&1 || \
aws budgets create-budget --account-id $ACCOUNT \
  --budget '{"BudgetName":"srca-real-charges","BudgetLimit":{"Amount":"1","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}' \
  --notifications-with-subscribers "[{\"Notification\":{\"NotificationType\":\"ACTUAL\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":100,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[{\"SubscriptionType\":\"EMAIL\",\"Address\":\"$BUDGET_EMAIL\"}]},{\"Notification\":{\"NotificationType\":\"FORECASTED\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":100,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[{\"SubscriptionType\":\"EMAIL\",\"Address\":\"$BUDGET_EMAIL\"}]}]"

# ---------- 1. Network (CloudFormation) ----------
say "1/8 VPC, subnets and security groups (CloudFormation stack $STACK)"
aws cloudformation deploy --stack-name $STACK --template-file infra/vpc.yaml --no-fail-on-empty-changeset
out(){ aws cloudformation describe-stacks --stack-name $STACK --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
VPC=$(out VpcId); PUB=$(out PublicSubnets); APPSG=$(out AppSecurityGroup); ALBSG=$(out AlbSecurityGroup); DBSG=$(out DbSecurityGroup); DBSUB=$(out DbSubnetGroup)
echo "VPC $VPC | public subnets $PUB"

# ---------- 2. Database (RDS PostgreSQL; password created and kept by Secrets Manager) ----------
say "2/8 RDS PostgreSQL ($DB) - this step takes about 10 minutes the first time"
if ! aws rds describe-db-instances --db-instance-identifier $DB >/dev/null 2>&1; then
  aws rds create-db-instance --db-instance-identifier $DB --engine postgres \
    --db-instance-class db.t4g.micro --allocated-storage 20 --storage-type gp3 --storage-encrypted \
    --master-username srcaadmin --manage-master-user-password \
    --db-name srca --db-subnet-group-name "$DBSUB" --vpc-security-group-ids "$DBSG" \
    --no-publicly-accessible --backup-retention-period 7 --preferred-backup-window 13:00-13:30 \
    --copy-tags-to-snapshot --deletion-protection --tags Key=Project,Value=srca >/dev/null
fi
aws rds wait db-instance-available --db-instance-identifier $DB
DBHOST=$(aws rds describe-db-instances --db-instance-identifier $DB --query 'DBInstances[0].Endpoint.Address' --output text)
DBSECRET=$(aws rds describe-db-instances --db-instance-identifier $DB --query 'DBInstances[0].MasterUserSecret.SecretArn' --output text)
echo "Database ready: $DBHOST (daily automated backups kept 7 days)"

# ---------- 3. Session secret ----------
say "3/8 Session secret in Secrets Manager"
SESSARN=$(aws secretsmanager describe-secret --secret-id srca/session-secret --query ARN --output text 2>/dev/null || \
  aws secretsmanager create-secret --name srca/session-secret --secret-string "$(openssl rand -base64 48)" --query ARN --output text)

# ---------- 4. IAM roles for Beanstalk (least privilege: may read only these two secrets) ----------
say "4/8 IAM roles"
if ! aws iam get-role --role-name aws-elasticbeanstalk-ec2-role >/dev/null 2>&1; then
  aws iam create-role --role-name aws-elasticbeanstalk-ec2-role --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  aws iam attach-role-policy --role-name aws-elasticbeanstalk-ec2-role --policy-arn arn:aws:iam::aws:policy/AWSElasticBeanstalkWebTier
  aws iam create-instance-profile --instance-profile-name aws-elasticbeanstalk-ec2-role >/dev/null
  aws iam add-role-to-instance-profile --instance-profile-name aws-elasticbeanstalk-ec2-role --role-name aws-elasticbeanstalk-ec2-role
  sleep 10
fi
aws iam put-role-policy --role-name aws-elasticbeanstalk-ec2-role --policy-name srca-read-secrets --policy-document \
  "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"secretsmanager:GetSecretValue\",\"Resource\":[\"$DBSECRET\",\"$SESSARN\"]}]}"
if ! aws iam get-role --role-name aws-elasticbeanstalk-service-role >/dev/null 2>&1; then
  aws iam create-role --role-name aws-elasticbeanstalk-service-role --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"elasticbeanstalk.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  aws iam attach-role-policy --role-name aws-elasticbeanstalk-service-role --policy-arn arn:aws:iam::aws:policy/service-role/AWSElasticBeanstalkEnhancedHealth
  aws iam attach-role-policy --role-name aws-elasticbeanstalk-service-role --policy-arn arn:aws:iam::aws:policy/AWSElasticBeanstalkManagedUpdatesCustomerRolePolicy
fi

# ---------- 5. DNS zone + HTTPS certificate ----------
say "5/8 Route 53 zone and HTTPS certificate for $DOMAIN"
ZONE=$(aws route53 list-hosted-zones-by-name --dns-name $DOMAIN --query "HostedZones[?Name=='$DOMAIN.'].Id | [0]" --output text | sed 's#/hostedzone/##')
if [ "$ZONE" = "None" ] || [ -z "$ZONE" ]; then
  ZONE=$(aws route53 create-hosted-zone --name $DOMAIN --caller-reference "srca-$(date +%s)" --query HostedZone.Id --output text | sed 's#/hostedzone/##')
  NS=$(aws route53 get-hosted-zone --id $ZONE --query 'DelegationSet.NameServers' --output text)
  aws route53domains update-domain-nameservers --region us-east-1 --domain-name $DOMAIN --nameservers $(for n in $NS; do printf 'Name=%s ' $n; done) >/dev/null
  echo "Created hosted zone $ZONE and pointed the domain at it"
fi
CERT=$(aws acm list-certificates --query "CertificateSummaryList[?DomainName=='$DOMAIN'].CertificateArn | [0]" --output text)
if [ "$CERT" = "None" ] || [ -z "$CERT" ]; then
  CERT=$(aws acm request-certificate --domain-name $DOMAIN --subject-alternative-names www.$DOMAIN --validation-method DNS --query CertificateArn --output text)
  sleep 15
fi
for i in 0 1; do
  read -r RN RT RV < <(aws acm describe-certificate --certificate-arn $CERT --query "Certificate.DomainValidationOptions[$i].ResourceRecord.[Name,Type,Value]" --output text)
  [ "$RN" = "None" ] && continue
  aws route53 change-resource-record-sets --hosted-zone-id $ZONE --change-batch "{\"Changes\":[{\"Action\":\"UPSERT\",\"ResourceRecordSet\":{\"Name\":\"$RN\",\"Type\":\"$RT\",\"TTL\":300,\"ResourceRecords\":[{\"Value\":\"$RV\"}]}}]}" >/dev/null
done
echo "Waiting for the certificate to be issued (usually 2-10 minutes)..."
aws acm wait certificate-validated --certificate-arn $CERT

# ---------- 6. Application version from this repo ----------
say "6/8 Upload the app"
aws elasticbeanstalk describe-applications --application-names $APP --query 'Applications[0]' --output text | grep -q $APP || \
  aws elasticbeanstalk create-application --application-name $APP >/dev/null
BUCKET=$(aws elasticbeanstalk create-storage-location --query S3Bucket --output text)
VER="v$(date +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)"
rm -f /tmp/srca.zip && zip -qr /tmp/srca.zip . -x '.git/*' 'node_modules/*' 'server/test/*' 'docs/*' '.env' '.env.*' '*.zip'
aws s3 cp /tmp/srca.zip s3://$BUCKET/$APP/$VER.zip >/dev/null
aws elasticbeanstalk create-application-version --application-name $APP --version-label $VER --source-bundle S3Bucket=$BUCKET,S3Key=$APP/$VER.zip >/dev/null
echo "Uploaded $VER"

# ---------- 7. Elastic Beanstalk environment ----------
say "7/8 Elastic Beanstalk environment $ENV (about 10 minutes)"
if aws elasticbeanstalk describe-environments --environment-names $ENV --query "Environments[?Status!='Terminated'] | [0].EnvironmentName" --output text | grep -q $ENV; then
  aws elasticbeanstalk update-environment --environment-name $ENV --version-label $VER >/dev/null
else
  STACKNAME=$(aws elasticbeanstalk list-available-solution-stacks --query "SolutionStacks[?contains(@, 'Amazon Linux 2023') && contains(@, 'Node.js 22')] | [0]" --output text)
  echo "Platform: $STACKNAME"
  cat > /tmp/eb-options.json <<EOF
[
 {"Namespace":"aws:ec2:vpc","OptionName":"VPCId","Value":"$VPC"},
 {"Namespace":"aws:ec2:vpc","OptionName":"Subnets","Value":"$PUB"},
 {"Namespace":"aws:ec2:vpc","OptionName":"ELBSubnets","Value":"$PUB"},
 {"Namespace":"aws:ec2:vpc","OptionName":"ELBScheme","Value":"public"},
 {"Namespace":"aws:ec2:vpc","OptionName":"AssociatePublicIpAddress","Value":"true"},
 {"Namespace":"aws:elasticbeanstalk:environment","OptionName":"EnvironmentType","Value":"LoadBalanced"},
 {"Namespace":"aws:elasticbeanstalk:environment","OptionName":"LoadBalancerType","Value":"application"},
 {"Namespace":"aws:elasticbeanstalk:environment","OptionName":"ServiceRole","Value":"aws-elasticbeanstalk-service-role"},
 {"Namespace":"aws:autoscaling:launchconfiguration","OptionName":"IamInstanceProfile","Value":"aws-elasticbeanstalk-ec2-role"},
 {"Namespace":"aws:autoscaling:launchconfiguration","OptionName":"SecurityGroups","Value":"$APPSG"},
 {"Namespace":"aws:ec2:instances","OptionName":"InstanceTypes","Value":"t3.micro"},
 {"Namespace":"aws:autoscaling:asg","OptionName":"MinSize","Value":"1"},
 {"Namespace":"aws:autoscaling:asg","OptionName":"MaxSize","Value":"2"},
 {"Namespace":"aws:elbv2:loadbalancer","OptionName":"SecurityGroups","Value":"$ALBSG"},
 {"Namespace":"aws:elbv2:loadbalancer","OptionName":"ManagedSecurityGroup","Value":"$ALBSG"},
 {"Namespace":"aws:elbv2:listener:443","OptionName":"Protocol","Value":"HTTPS"},
 {"Namespace":"aws:elbv2:listener:443","OptionName":"SSLCertificateArns","Value":"$CERT"},
 {"Namespace":"aws:elasticbeanstalk:healthreporting:system","OptionName":"SystemType","Value":"enhanced"},
 {"Namespace":"aws:elasticbeanstalk:application:environment","OptionName":"NODE_ENV","Value":"production"},
 {"Namespace":"aws:elasticbeanstalk:application:environment","OptionName":"RDS_HOSTNAME","Value":"$DBHOST"},
 {"Namespace":"aws:elasticbeanstalk:application:environment","OptionName":"RDS_PORT","Value":"5432"},
 {"Namespace":"aws:elasticbeanstalk:application:environment","OptionName":"RDS_DB_NAME","Value":"srca"},
 {"Namespace":"aws:elasticbeanstalk:application:environment","OptionName":"INIT_ADMIN_EMAIL","Value":"$ADMIN_EMAIL"},
 {"Namespace":"aws:elasticbeanstalk:application:environment","OptionName":"INIT_ADMIN_PASSWORD","Value":"$ADMIN_PW"},
 {"Namespace":"aws:elasticbeanstalk:application:environmentsecrets","OptionName":"RDS_USERNAME","Value":"$DBSECRET"},
 {"Namespace":"aws:elasticbeanstalk:application:environmentsecrets","OptionName":"RDS_PASSWORD","Value":"$DBSECRET"},
 {"Namespace":"aws:elasticbeanstalk:application:environmentsecrets","OptionName":"SESSION_SECRET","Value":"$SESSARN"}
]
EOF
  aws elasticbeanstalk create-environment --application-name $APP --environment-name $ENV --solution-stack-name "$STACKNAME" \
    --version-label $VER --option-settings file:///tmp/eb-options.json >/dev/null
  rm -f /tmp/eb-options.json; unset ADMIN_PW
fi
aws elasticbeanstalk wait environment-updated --environment-names $ENV 2>/dev/null || aws elasticbeanstalk wait environment-exists --environment-names $ENV
aws elasticbeanstalk describe-environments --environment-names $ENV --query 'Environments[0].[Status,Health,CNAME]' --output text

# ---------- 8. Point the domain at the load balancer ----------
say "8/8 DNS: $DOMAIN and www.$DOMAIN -> load balancer"
LBARN=$(aws elasticbeanstalk describe-environment-resources --environment-name $ENV --query 'EnvironmentResources.LoadBalancers[0].Name' --output text)
read -r LBDNS LBZONE < <(aws elbv2 describe-load-balancers --load-balancer-arns $LBARN --query 'LoadBalancers[0].[DNSName,CanonicalHostedZoneId]' --output text)
for NAME in $DOMAIN www.$DOMAIN; do
  aws route53 change-resource-record-sets --hosted-zone-id $ZONE --change-batch "{\"Changes\":[{\"Action\":\"UPSERT\",\"ResourceRecordSet\":{\"Name\":\"$NAME\",\"Type\":\"A\",\"AliasTarget\":{\"HostedZoneId\":\"$LBZONE\",\"DNSName\":\"dualstack.$LBDNS\",\"EvaluateTargetHealth\":true}}}]}" >/dev/null
done
say "Done. In a few minutes: https://$DOMAIN  (staff: https://$DOMAIN/#admin)"
echo "After your first sign-in, remove INIT_ADMIN_EMAIL and INIT_ADMIN_PASSWORD in Beanstalk > Configuration > Environment properties."
echo "When INTEX is graded, run: bash infra/aws-teardown.sh   (deletes everything so no credits are used)"
